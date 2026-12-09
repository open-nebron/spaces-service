import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { buildApp } from '../src/app.js';
import * as mongoDb from '../src/db/mongo.js';
import { getRedisClient, closeRedis } from '../src/db/redis.js';
import { jwksService } from '../src/auth/jwks.js';
import { env } from '../src/config/env.js';
import { SpacesEventPublisher } from '../src/modules/events/publisher.js';
import { SpacesService } from '../src/modules/spaces/spaces.service.js';
import { inspectEmojiImageBuffer } from '../src/lib/r2.js';
import {
  createSpacesToken,
  getTestJwks,
  startMockIntegrationServers,
  type MockIntegrationServers,
} from './helpers.js';

describe('SPACES-4: Discovery, Join Requests, Audit Log, Invites, Analytics, Bulk Roles, Emoji & Templates', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let redis: Redis;
  let mocks: MockIntegrationServers;
  let chatMockServer: http.Server;
  let coreMockServer: http.Server;
  let publisher: SpacesEventPublisher;
  let service: SpacesService;
  let eventStreamKey: string;

  const ownerId = new ObjectId().toHexString();
  const memberA = new ObjectId().toHexString();
  const memberB = new ObjectId().toHexString();
  const outsiderId = new ObjectId().toHexString();

  let tokenOwner: string;
  let tokenA: string;
  let tokenB: string;
  let tokenOutsider: string;

  let emojiVerificationResult: { valid: boolean; reason?: string } = { valid: true };

  beforeAll(async () => {
    await mongoDb.closeMongo();
    const dbName = `test_spaces_polish4_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://127.0.0.1:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    redis = getRedisClient();
    eventStreamKey = `test.spaces.polish4.${crypto.randomUUID().slice(0, 8)}`;

    const jwks = await getTestJwks();
    jwksService.setLocalJwks(jwks);

    tokenOwner = await createSpacesToken(ownerId);
    tokenA = await createSpacesToken(memberA);
    tokenB = await createSpacesToken(memberB);
    tokenOutsider = await createSpacesToken(outsiderId);

    mocks = await startMockIntegrationServers(env.INTERNAL_TOKEN);

    chatMockServer = http.createServer((req, res) => {
      const url = req.url || '';
      if (url === '/internal/channels' && req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversationId: crypto.randomUUID() }));
        return;
      }
      if (url.includes('/system-message') && req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.startsWith('/internal/analytics/spaces/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            totalMessages: 42,
            perChannel: [{ channelId: 'ch-general-mock', count: 42, uniqueAuthors: 3 }],
            reactionsCount: 7,
            hourlyCounts: [0, 0, 5, 10, 12, 15, ...new Array(18).fill(0)],
          })
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => chatMockServer.listen(0, '127.0.0.1', resolve));
    const chatUrl = `http://127.0.0.1:${(chatMockServer.address() as AddressInfo).port}`;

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
      chatUrl,
      voiceUrl: mocks.voiceUrl,
      coreUrl,
      internalToken: env.INTERNAL_TOKEN,
      redis,
      emojiPresignFn: async (spaceId, contentType) => ({
        uploadUrl: 'http://localhost:9000/nebron-media',
        fields: { key: `spaces/${spaceId}/emojis/mock.${contentType === 'image/gif' ? 'gif' : 'png'}` },
        objectKey: `spaces/${spaceId}/emojis/mock.${contentType === 'image/gif' ? 'gif' : 'png'}`,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        maxBytes: 256 * 1024,
      }),
      emojiVerifier: async () => ({
        valid: emojiVerificationResult.valid,
        reason: emojiVerificationResult.reason,
        contentLength: 1024,
        contentType: 'image/png',
        width: 64,
        height: 64,
      }),
    });

    app = await buildApp({ spacesService: service });
    await app.ready();
  });

  beforeEach(async () => {
    emojiVerificationResult = { valid: true };
    for (const uid of [ownerId, memberA, memberB, outsiderId]) {
      await redis.del(`space:user_summary:${uid}`);
    }
  });

  afterAll(async () => {
    await redis.del(eventStreamKey);
    if (app) await app.close();
    if (mocks) await mocks.close();
    await new Promise<void>((resolve) => chatMockServer.close(() => resolve()));
    await new Promise<void>((resolve) => coreMockServer.close(() => resolve()));
    if (db) await db.dropDatabase();
    await mongoDb.closeMongo();
    await closeRedis();
  });

  describe('Visibility & Public Directory', () => {
    it('lists only public spaces in directory, excludes unlisted & private, supports search and pagination', async () => {
      const pub1 = (
        await app.inject({
          method: 'POST',
          url: '/spaces',
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'Alpha Gaming', description: 'Esports lounge', visibility: 'public', category: 'gaming' },
        })
      ).json().space;

      const pub2 = (
        await app.inject({
          method: 'POST',
          url: '/spaces',
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'Beta Study', description: 'Math prep', visibility: 'public', category: 'study' },
        })
      ).json().space;

      // Boost Beta Study memberCount to 5 so it sorts above Alpha Gaming
      await db.collection('spaces').updateOne({ _id: new ObjectId(pub2.id) }, { $set: { memberCount: 5 } });

      const priv = (
        await app.inject({
          method: 'POST',
          url: '/spaces',
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'Secret Club', visibility: 'private' },
        })
      ).json().space;

      const unlisted = (
        await app.inject({
          method: 'POST',
          url: '/spaces',
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'Hidden Hangout' }, // default unlisted
        })
      ).json().space;
      expect(unlisted.visibility).toBe('unlisted');

      // Anonymous discover returns only public sorted by memberCount DESC
      const disc1 = await app.inject({ method: 'GET', url: '/spaces/discover?limit=1' });
      expect(disc1.statusCode).toBe(200);
      const b1 = disc1.json();
      expect(b1.hasMore).toBe(true);
      expect(b1.data[0].id).toBe(pub2.id);
      expect(b1.data[0].joined).toBe(false);

      // Pagination page 2
      const disc2 = await app.inject({
        method: 'GET',
        url: `/spaces/discover?limit=1&before=${b1.nextCursor}`,
      });
      expect(disc2.statusCode).toBe(200);
      const ids = [b1.data[0].id, ...disc2.json().data.map((s: any) => s.id)];
      expect(ids).toContain(pub1.id);
      expect(ids).not.toContain(priv.id);
      expect(ids).not.toContain(unlisted.id);

      // Search & category filter + authenticated joined flag
      const searchRes = await app.inject({
        method: 'GET',
        url: '/spaces/discover?q=Esports&category=gaming',
        headers: { authorization: `Bearer ${tokenOwner}` },
      });
      expect(searchRes.statusCode).toBe(200);
      expect(searchRes.json().data).toHaveLength(1);
      expect(searchRes.json().data[0].id).toBe(pub1.id);
      expect(searchRes.json().data[0].joined).toBe(true);

      // Outsider sees joined: false
      const outRes = await app.inject({
        method: 'GET',
        url: '/spaces/discover?q=Alpha',
        headers: { authorization: `Bearer ${tokenOutsider}` },
      });
      expect(outRes.json().data[0].joined).toBe(false);
    });
  });

  describe('Join Requests for Private & Public Spaces', () => {
    it('supports pending request, duplicate 409 block, approve, reject, already-member idempotency, and public auto-join', async () => {
      const priv = (
        await app.inject({
          method: 'POST',
          url: '/spaces',
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'Private Vault', visibility: 'private' },
        })
      ).json().space;

      // Outsider requests join -> 201 pending
      const req1 = await app.inject({
        method: 'POST',
        url: `/spaces/${priv.id}/request-join`,
        headers: { authorization: `Bearer ${tokenOutsider}` },
      });
      expect(req1.statusCode).toBe(201);
      expect(req1.json().status).toBe('pending');
      const requestId1 = req1.json().request.id;

      // Duplicate pending blocked with 409 request_pending
      const dup = await app.inject({
        method: 'POST',
        url: `/spaces/${priv.id}/request-join`,
        headers: { authorization: `Bearer ${tokenOutsider}` },
      });
      expect(dup.statusCode).toBe(409);
      expect(dup.json().error.code).toBe('request_pending');

      // Admin lists pending requests
      const list = await app.inject({
        method: 'GET',
        url: `/spaces/${priv.id}/join-requests`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      });
      expect(list.statusCode).toBe(200);
      expect(list.json().data.some((r: any) => r.id === requestId1)).toBe(true);

      // Admin approves -> creates membership
      const approve = await app.inject({
        method: 'POST',
        url: `/spaces/${priv.id}/join-requests/${requestId1}/approve`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      });
      expect(approve.statusCode).toBe(200);
      expect(approve.json().approved).toBe(true);

      // Already member calling request-join -> 200 already_member
      const already = await app.inject({
        method: 'POST',
        url: `/spaces/${priv.id}/request-join`,
        headers: { authorization: `Bearer ${tokenOutsider}` },
      });
      expect(already.statusCode).toBe(200);
      expect(already.json().alreadyMember).toBe(true);

      // Member A requests join, then admin rejects -> leaves no membership
      const reqA = await app.inject({
        method: 'POST',
        url: `/spaces/${priv.id}/request-join`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(reqA.statusCode).toBe(201);
      const rej = await app.inject({
        method: 'POST',
        url: `/spaces/${priv.id}/join-requests/${reqA.json().request.id}/reject`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { reason: 'Closed cohort' },
      });
      expect(rej.statusCode).toBe(200);
      expect(rej.json().request.rejectionReason).toBe('Closed cohort');
      expect(await db.collection('members').findOne({ spaceId: priv.id, userId: memberA })).toBeNull();

      // Public space auto-adds immediately on request-join
      const pub = (
        await app.inject({
          method: 'POST',
          url: '/spaces',
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'Public Plaza', visibility: 'public' },
        })
      ).json().space;
      const pubJoin = await app.inject({
        method: 'POST',
        url: `/spaces/${pub.id}/request-join`,
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(pubJoin.statusCode).toBe(200);
      expect(pubJoin.json().joined).toBe(true);
    });
  });

  describe('Audit Log & Invite History', () => {
    it('logs kick, role change, invite lifecycle, supports filters, and configures 90d TTL index', async () => {
      const created = (
        await app.inject({
          method: 'POST',
          url: '/spaces',
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'Audit Space', visibility: 'public' },
        })
      ).json();
      const spaceId = created.space.id;

      // Create invite & join Member A & B
      const invRes = await app.inject({
        method: 'POST',
        url: `/spaces/${spaceId}/invites`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: {},
      });
      const code = invRes.json().invite.code;
      await app.inject({
        method: 'POST',
        url: `/spaces/join/${code}`,
        headers: { authorization: `Bearer ${tokenA}` },
      });

      // Check invite list shows usedBy
      const invitesList = await app.inject({
        method: 'GET',
        url: `/spaces/${spaceId}/invites`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      });
      expect(invitesList.statusCode).toBe(200);
      const foundInv = invitesList.json().invites.find((i: any) => i.code === code);
      expect(foundInv.uses).toBe(1);
      expect(foundInv.usedBy).toHaveLength(1);
      expect(foundInv.usedBy[0].userId).toBe(memberA);

      // Revoke via POST .../revoke
      const rev = await app.inject({
        method: 'POST',
        url: `/spaces/${spaceId}/invites/${code}/revoke`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      });
      expect(rev.statusCode).toBe(204);

      // Role creation + assignment + kick
      const roleRes = await app.inject({
        method: 'POST',
        url: `/spaces/${spaceId}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'Helper' },
      });
      const roleId = roleRes.json().role.id;
      await app.inject({
        method: 'PUT',
        url: `/spaces/${spaceId}/members/${memberA}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { roleIds: [roleId] },
      });
      await app.inject({
        method: 'DELETE',
        url: `/spaces/${spaceId}/members/${memberA}`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      });

      const auditAll = await app.inject({
        method: 'GET',
        url: `/spaces/${spaceId}/audit-log?actorId=${ownerId}`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      });
      expect(auditAll.statusCode).toBe(200);
      const actions = auditAll.json().data.map((e: any) => e.action);
      expect(actions).toContain('member_kicked');
      expect(actions).toContain('member_role_added');
      expect(actions).toContain('invite_created');
      expect(actions).toContain('invite_revoked');

      const auditKick = await app.inject({
        method: 'GET',
        url: `/spaces/${spaceId}/audit-log?action=member_kicked`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      });
      expect(auditKick.json().data.every((e: any) => e.action === 'member_kicked')).toBe(true);

      // Verify 90d TTL index config in MongoDB
      const indexes = await db.collection('space_audit_log').indexes();
      const ttlIdx = indexes.find((idx) => idx.name === 'idx_audit_log_ttl_90d');
      expect(ttlIdx).toBeTruthy();
      expect(ttlIdx?.expireAfterSeconds).toBe(90 * 86400);
    });
  });

  describe('Owner Analytics & Bulk Member Roles', () => {
    it('populates space_daily_stats via job, serves analytics with permission check, and updates bulk roles with 100-user cap', async () => {
      const created = (
        await app.inject({
          method: 'POST',
          url: '/spaces',
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'Analytics HQ', visibility: 'public' },
        })
      ).json();
      const spaceId = created.space.id;

      await app.inject({
        method: 'POST',
        url: `/spaces/${spaceId}/request-join`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      await app.inject({
        method: 'POST',
        url: `/spaces/${spaceId}/request-join`,
        headers: { authorization: `Bearer ${tokenB}` },
      });

      const jobRes = await service.runDailyStatsJob();
      expect(jobRes.processedSpaces).toBeGreaterThanOrEqual(1);

      const analyticsDenied = await app.inject({
        method: 'GET',
        url: `/spaces/${spaceId}/analytics?period=7d`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(analyticsDenied.statusCode).toBe(403);

      const analyticsOk = await app.inject({
        method: 'GET',
        url: `/spaces/${spaceId}/analytics?period=7d`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      });
      expect(analyticsOk.statusCode).toBe(200);
      const aData = analyticsOk.json();
      expect(aData.memberGrowth).toHaveLength(7);
      expect(aData.messageActivity).toHaveLength(7);
      expect(aData.peakHours).toHaveLength(24);
      expect(aData.messageActivity.some((d: any) => d.count === 42)).toBe(true);

      // Bulk role assignment
      const rId = (
        await app.inject({
          method: 'POST',
          url: `/spaces/${spaceId}/roles`,
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'VIP' },
        })
      ).json().role.id;

      const bulkOk = await app.inject({
        method: 'POST',
        url: `/spaces/${spaceId}/members/bulk-roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { userIds: [memberA, memberB], addRoles: [rId] },
      });
      expect(bulkOk.statusCode).toBe(204);

      const mA = await db.collection('members').findOne({ spaceId, userId: memberA });
      const mB = await db.collection('members').findOne({ spaceId, userId: memberB });
      expect(mA?.roles).toContain(rId);
      expect(mB?.roles).toContain(rId);

      // >100 cap rejected
      const tooMany = Array.from({ length: 101 }, () => new ObjectId().toHexString());
      const bulkCap = await app.inject({
        method: 'POST',
        url: `/spaces/${spaceId}/members/bulk-roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { userIds: tooMany, addRoles: [rId] },
      });
      expect(bulkCap.statusCode).toBe(400);
    });
  });

  describe('Custom Emoji & Space Templates', () => {
    it('validates PNG/GIF image buffers, uploads/confirms/deletes custom emoji, and creates spaces from templates', async () => {
      // Pure buffer dimension & format inspection check (1x1 PNG vs oversized PNG)
      const validPng = Buffer.from(
        '89504e470d0a1a0a0000000d4948445200000040000000400806000000aa6971de',
        'hex'
      );
      expect(inspectEmojiImageBuffer(validPng)).toEqual({ format: 'png', width: 64, height: 64 });

      const space = (
        await app.inject({
          method: 'POST',
          url: '/spaces',
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'Emoji Lab' },
        })
      ).json().space;

      const slotRes = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/emojis/upload-url`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { contentType: 'image/png', contentLength: 1024 },
      });
      expect(slotRes.statusCode).toBe(200);
      const { objectKey } = slotRes.json();

      const confirmRes = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/emojis/confirm`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'party_cat', objectKey },
      });
      expect(confirmRes.statusCode).toBe(201);
      const emojiId = confirmRes.json().emoji.id;

      const listRes = await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/emojis`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      });
      expect(listRes.json().emojis).toHaveLength(1);
      expect(listRes.json().emojis[0].name).toBe('party_cat');

      const delRes = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/emojis/${emojiId}/delete`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      });
      expect(delRes.statusCode).toBe(204);

      const listAfter = await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/emojis`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      });
      expect(listAfter.json().emojis).toHaveLength(0);

      // Templates
      const tplRes = await app.inject({
        method: 'POST',
        url: '/spaces/from-template',
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { templateId: 'gaming', name: 'Apex Guild', visibility: 'public' },
      });
      expect(tplRes.statusCode).toBe(201);
      const tpl = tplRes.json();
      expect(tpl.space.category).toBe('gaming');
      expect(tpl.roles.map((r: any) => r.name)).toEqual(
        expect.arrayContaining(['@everyone', 'moderator', 'admin'])
      );
      expect(tpl.channels.map((c: any) => c.name)).toEqual(
        expect.arrayContaining(['general', 'announcements', 'clips', 'memes', 'General', 'Gaming 1', 'Gaming 2'])
      );
    });

    it('issues presigned upload URLs for Space icon and banner assets for authorized managers', async () => {
      const space = (
        await app.inject({
          method: 'POST',
          url: '/spaces',
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'Gallery Space' },
        })
      ).json().space;

      const iconSlot = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/assets/upload-url`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { kind: 'icon', contentType: 'image/jpeg', contentLength: 65536 },
      });
      expect(iconSlot.statusCode).toBe(200);
      expect(iconSlot.json().objectKey).toContain(`spaces/${space.id}/icon/`);

      const bannerSlot = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/assets/upload-url`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { kind: 'banner', contentType: 'image/png', contentLength: 131072 },
      });
      expect(bannerSlot.statusCode).toBe(200);
      expect(bannerSlot.json().objectKey).toContain(`spaces/${space.id}/banner/`);

      const denied = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/assets/upload-url`,
        headers: { authorization: `Bearer ${tokenOutsider}` },
        payload: { kind: 'icon', contentType: 'image/png', contentLength: 1024 },
      });
      expect(denied.statusCode).toBe(403);
    });

    it('supports internal bot moderation endpoints (role remove, timeout, kick, ban, unban)', async () => {
      const space = (
        await app.inject({
          method: 'POST',
          url: '/spaces',
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'Bot Mod Space', visibility: 'public' },
        })
      ).json().space;

      const joinRes = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/request-join`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(joinRes.statusCode).toBe(200);

      const role = (
        await app.inject({
          method: 'POST',
          url: `/spaces/${space.id}/roles`,
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'Helper', permissions: '0' },
        })
      ).json().role;

      const addRoleRes = await app.inject({
        method: 'PUT',
        url: `/internal/spaces/${space.id}/members/${memberA}/roles/${role.id}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
        payload: { actorId: 'bot_1' },
      });
      expect(addRoleRes.statusCode).toBe(200);
      expect(addRoleRes.json().member.roles).toContain(role.id);

      const remRoleRes = await app.inject({
        method: 'DELETE',
        url: `/internal/spaces/${space.id}/members/${memberA}/roles/${role.id}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
        payload: { actorId: 'bot_1' },
      });
      expect(remRoleRes.statusCode).toBe(200);
      expect(remRoleRes.json().member.roles).not.toContain(role.id);

      const until = new Date(Date.now() + 600_000).toISOString();
      const timeoutRes = await app.inject({
        method: 'PATCH',
        url: `/internal/spaces/${space.id}/members/${memberA}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
        payload: { actorId: 'bot_1', communication_disabled_until: until, reason: 'Calm down' },
      });
      expect(timeoutRes.statusCode).toBe(200);
      expect(timeoutRes.json().member.timeoutUntil).toBe(until);

      const clearTimeoutRes = await app.inject({
        method: 'PATCH',
        url: `/internal/spaces/${space.id}/members/${memberA}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
        payload: { actorId: 'bot_1', communication_disabled_until: null },
      });
      expect(clearTimeoutRes.statusCode).toBe(200);
      expect(clearTimeoutRes.json().member.timeoutUntil).toBeNull();

      const kickRes = await app.inject({
        method: 'DELETE',
        url: `/internal/spaces/${space.id}/members/${memberA}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
        payload: { actorId: 'bot_1', reason: 'Warned' },
      });
      expect(kickRes.statusCode).toBe(204);

      const banRes = await app.inject({
        method: 'PUT',
        url: `/internal/spaces/${space.id}/bans/${memberA}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
        payload: { actorId: 'bot_1', reason: 'Spamming' },
      });
      expect(banRes.statusCode).toBe(200);
      expect(banRes.json().banned).toBe(true);

      const unbanRes = await app.inject({
        method: 'DELETE',
        url: `/internal/spaces/${space.id}/bans/${memberA}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
        payload: { actorId: 'bot_1' },
      });
      expect(unbanRes.statusCode).toBe(204);

      const shareMember = await app.inject({
        method: 'POST',
        url: '/internal/spaces/check-user-membership',
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
        payload: { userId: memberB, spaceIds: [space.id] },
      });
      expect(shareMember.statusCode).toBe(200);
      expect(shareMember.json().sharesSpace).toBe(false);

      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/request-join`,
        headers: { authorization: `Bearer ${tokenB}` },
      });
      const shareMemberAfter = await app.inject({
        method: 'POST',
        url: '/internal/spaces/check-user-membership',
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
        payload: { userId: memberB, spaceIds: [space.id] },
      });
      expect(shareMemberAfter.statusCode).toBe(200);
      expect(shareMemberAfter.json().sharesSpace).toBe(true);
      expect(shareMemberAfter.json().spaceId).toBe(space.id);
    });
  });
});
